// =======================================================
// CryptoBot Pro - Backend Trading Bot 24/7 (Node.js)
// Jalankan di: Render.com / Railway.app / Oracle Cloud
// Install: npm install express cors
// Start:   node server.js
// =======================================================

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const STATE_FILE = path.join(__dirname, 'bot_state.json');
const HISTORY_FILE = path.join(__dirname, 'trade_history.json');

// Konfigurasi default bot
const CONFIG = {
    symbol: 'BTC',
    timeframe: '1m',
    marginPerTrade: 500,
    leverage: 10,
    tpPct: 1.2,
    slPct: 0.6,
    mode: 'balanced', // 'balanced' | 'aggressive' | 'conservative'
    initialBalance: 10000,
    pollIntervalMs: 5000 // Cek pasar setiap 5 detik
};

// State utama bot (tersimpan otomatis di bot_state.json)
let state = {
    balance: CONFIG.initialBalance,
    positions: [],
    history: [],
    totalTrades: 0,
    winningTrades: 0,
    realizedPnlTotal: 0,
    botActive: true,
    currentPrice: 0,
    provider: 'INITIALIZING',
    lastSignal: 'WAIT',
    lastReason: 'Menunggu data pasar...',
    lastUpdate: new Date().toISOString(),
    lastTradeTime: 0,
    prediction: {
        bias: 'NETRAL',
        confidence: 50,
        targetPrice: 0,
        support: 0,
        resistance: 0,
        plan: 'Menunggu data pasar yang cukup untuk menyusun rencana trading.'
    },
    logs: []
};

function addLog(msg) {
    const line = `[${new Date().toISOString()}] ${msg}`;
    console.log(line);
    state.logs.unshift(line);
    if (state.logs.length > 50) state.logs.pop();
}

function saveState() {
    try {
        fs.writeFileSync(STATE_FILE, JSON.stringify({ ...state, savedConfig: CONFIG }, null, 2));
    } catch (e) {
        console.error('Gagal menyimpan state:', e.message);
    }
}

// Arsip riwayat permanen (tidak terhapus meski saldo direset)
let permanentHistory = [];

function loadHistory() {
    try {
        if (fs.existsSync(HISTORY_FILE)) {
            permanentHistory = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
            if (!Array.isArray(permanentHistory)) permanentHistory = [];
        }
    } catch (e) {
        console.error('Gagal memuat riwayat permanen:', e.message);
        permanentHistory = [];
    }
}

function saveHistory() {
    try {
        fs.writeFileSync(HISTORY_FILE, JSON.stringify(permanentHistory, null, 2));
    } catch (e) {
        console.error('Gagal menyimpan riwayat permanen:', e.message);
    }
}

function calcPeriodStats(days) {
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const trades = permanentHistory.filter(t => new Date(t.time).getTime() >= cutoff);
    const total = trades.length;
    const wins = trades.filter(t => Number(t.pnl) > 0).length;
    const losses = total - wins;
    const pnl = trades.reduce((sum, t) => sum + Number(t.pnl || 0), 0);
    return {
        total,
        wins,
        losses,
        winRate: total ? Number(((wins / total) * 100).toFixed(1)) : 0,
        lossRate: total ? Number(((losses / total) * 100).toFixed(1)) : 0,
        pnl: Number(pnl.toFixed(2))
    };
}

function getAllPeriodStats() {
    return {
        h24: calcPeriodStats(1),
        d7: calcPeriodStats(7),
        d30: calcPeriodStats(30)
    };
}

function loadState() {
    try {
        if (fs.existsSync(STATE_FILE)) {
            const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
            if (raw.savedConfig && typeof raw.savedConfig === 'object') {
                Object.assign(CONFIG, raw.savedConfig);
                delete raw.savedConfig;
            }
            state = { ...state, ...raw };
            addLog(`State bot sebelumnya berhasil dimuat (Pair aktif: ${CONFIG.symbol}/USDT).`);
        }
    } catch (e) {
        console.error('Gagal memuat state:', e.message);
    }
}

// ===========================
// INDIKATOR TEKNIKAL
// ===========================
function calculateEMA(closes, period) {
    if (closes.length < period) return null;
    const k = 2 / (period + 1);
    let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
    for (let i = period; i < closes.length; i++) {
        ema = closes[i] * k + ema * (1 - k);
    }
    return ema;
}

function calculateRSI(closes, period = 14) {
    if (closes.length <= period) return 50;
    let gains = 0, losses = 0;
    for (let i = closes.length - period; i < closes.length; i++) {
        const diff = closes[i] - closes[i - 1];
        if (diff >= 0) gains += diff; else losses -= diff;
    }
    const avgGain = gains / period;
    const avgLoss = losses / period;
    if (avgLoss === 0) return 100;
    return 100 - (100 / (1 + avgGain / avgLoss));
}

// ===========================
// MULTI-API (TANPA BINANCE)
// ===========================
async function fetchCandlesMultiAPI(sym = CONFIG.symbol) {
    // 1. CryptoCompare
    try {
        const res = await fetch(`https://min-api.cryptocompare.com/data/v2/histominute?fsym=${sym}&tsym=USDT&limit=40`);
        const json = await res.json();
        if (json.Response === 'Success' && json.Data?.Data?.length) {
            return { provider: 'CRYPTOCOMPARE', closes: json.Data.Data.map(d => d.close) };
        }
    } catch (e) {}

    // 2. OKX
    try {
        const res = await fetch(`https://www.okx.com/api/v5/market/candles?instId=${sym}-USDT&bar=1m&limit=40`);
        const json = await res.json();
        if (json.code === '0' && json.data?.length) {
            return { provider: 'OKX', closes: json.data.map(d => parseFloat(d[4])).reverse() };
        }
    } catch (e) {}

    // 3. Bybit
    try {
        const res = await fetch(`https://api.bybit.com/v5/market/kline?category=spot&symbol=${sym}USDT&interval=1&limit=40`);
        const json = await res.json();
        if (json.retCode === 0 && json.result?.list?.length) {
            return { provider: 'BYBIT', closes: json.result.list.map(d => parseFloat(d[4])).reverse() };
        }
    } catch (e) {}

    throw new Error('Semua API eksternal gagal dijangkau.');
}

// Endpoint proxy agar browser selalu mendapat harga asli tanpa terblokir ISP/CORS
app.get('/api/candles', async (req, res) => {
    const sym = (req.query.symbol || CONFIG.symbol).toUpperCase();
    const tf = req.query.tf || '1m';
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 200);

    // 1. Binance (sering lancar dari server cloud Railway)
    try {
        const iv = tf === '1h' ? '1h' : tf;
        const r = await fetch(`https://api.binance.com/api/v3/klines?symbol=${sym}USDT&interval=${iv}&limit=${limit}`);
        if (r.ok) {
            const j = await r.json();
            if (Array.isArray(j) && j.length) {
                const candles = j.map(d => ({
                    time: Math.floor(Number(d[0]) / 1000),
                    open: parseFloat(d[1]),
                    high: parseFloat(d[2]),
                    low: parseFloat(d[3]),
                    close: parseFloat(d[4])
                }));
                return res.json({ ok: true, provider: 'BINANCE', candles });
            }
        }
    } catch (e) {}

    // 2. OKX
    try {
        const bar = tf === '1h' ? '1H' : tf;
        const r = await fetch(`https://www.okx.com/api/v5/market/candles?instId=${sym}-USDT&bar=${bar}&limit=${limit}`);
        const j = await r.json();
        if (j.code === '0' && j.data?.length) {
            const candles = j.data.map(d => ({
                time: Math.floor(Number(d[0]) / 1000),
                open: parseFloat(d[1]),
                high: parseFloat(d[2]),
                low: parseFloat(d[3]),
                close: parseFloat(d[4])
            })).reverse();
            return res.json({ ok: true, provider: 'OKX', candles });
        }
    } catch (e) {}

    // 3. Bybit
    try {
        const iv = tf === '1m' ? '1' : tf === '5m' ? '5' : tf === '15m' ? '15' : '60';
        const r = await fetch(`https://api.bybit.com/v5/market/kline?category=spot&symbol=${sym}USDT&interval=${iv}&limit=${limit}`);
        const j = await r.json();
        if (j.retCode === 0 && j.result?.list?.length) {
            const candles = j.result.list.map(d => ({
                time: Math.floor(Number(d[0]) / 1000),
                open: parseFloat(d[1]),
                high: parseFloat(d[2]),
                low: parseFloat(d[3]),
                close: parseFloat(d[4])
            })).reverse();
            return res.json({ ok: true, provider: 'BYBIT', candles });
        }
    } catch (e) {}

    // 4. CryptoCompare
    try {
        const endpoint = tf === '1h' ? 'histohour' : 'histominute';
        const agg = tf === '5m' ? 5 : tf === '15m' ? 15 : 1;
        const r = await fetch(`https://min-api.cryptocompare.com/data/v2/${endpoint}?fsym=${sym}&tsym=USDT&limit=${limit}&aggregate=${agg}`);
        const j = await r.json();
        if (j.Response === 'Success' && j.Data?.Data?.length) {
            const candles = j.Data.Data.map(d => ({
                time: d.time, open: d.open, high: d.high, low: d.low, close: d.close
            }));
            return res.json({ ok: true, provider: 'CRYPTOCOMPARE', candles });
        }
    } catch (e) {}

    res.status(502).json({ ok: false, error: 'Semua API pasar gagal dijangkau dari server.' });
});

// ===========================
// LOGIKA BOT 24 JAM
// ===========================
function openPosition(side, price) {
    const { marginPerTrade, leverage, tpPct, slPct, symbol } = CONFIG;
    if (state.balance < marginPerTrade) return;

    const tpPrice = side === 'LONG' ? price * (1 + tpPct / 100) : price * (1 - tpPct / 100);
    const slPrice = side === 'LONG' ? price * (1 - slPct / 100) : price * (1 + slPct / 100);

    state.balance -= marginPerTrade;
    state.positions.push({
        id: 'BOT-' + Date.now(),
        symbol,
        side,
        margin: marginPerTrade,
        leverage,
        entryPrice: price,
        tpPrice,
        slPrice,
        openedAt: new Date().toISOString()
    });
    state.lastTradeTime = Date.now();
    addLog(`BUKA ${side} ${symbol}/USDT (${leverage}x) @ $${price.toFixed(2)} | TP: $${tpPrice.toFixed(2)} | SL: $${slPrice.toFixed(2)}`);
    saveState();
}

function closePosition(posId, currentPrice, reason) {
    const idx = state.positions.findIndex(p => p.id === posId);
    if (idx === -1) return;
    const pos = state.positions[idx];
    const diffPct = (currentPrice - pos.entryPrice) / pos.entryPrice;
    const pnl = (pos.side === 'LONG' ? diffPct : -diffPct) * pos.margin * pos.leverage;

    state.balance += pos.margin + pnl;
    state.totalTrades += 1;
    if (pnl > 0) state.winningTrades += 1;
    state.realizedPnlTotal += pnl;

    const tradeRecord = {
        time: new Date().toISOString(),
        symbol: pos.symbol,
        side: pos.side,
        entryPrice: pos.entryPrice,
        exitPrice: currentPrice,
        reason,
        pnl
    };

    state.history.unshift(tradeRecord);
    if (state.history.length > 50) state.history.pop();

    // Simpan juga ke arsip permanen (tidak akan hilang walau saldo direset)
    permanentHistory.unshift(tradeRecord);
    saveHistory();

    state.positions.splice(idx, 1);

    addLog(`TUTUP ${pos.side} ${pos.symbol} (${reason}) @ $${currentPrice.toFixed(2)} | PnL: $${pnl.toFixed(2)}`);
    saveState();
}

async function botTick() {
    if (!state.botActive) return;

    try {
        const { provider, closes } = await fetchCandlesMultiAPI(CONFIG.symbol);
        if (!Array.isArray(closes) || closes.length < 22) {
            addLog(`Data candle ${CONFIG.symbol} belum cukup (${closes?.length || 0} bar). Menunggu...`);
            return;
        }
        const price = closes[closes.length - 1];
        const ema9 = calculateEMA(closes, 9);
        const ema21 = calculateEMA(closes, 21);
        const rsi = calculateRSI(closes, 14);

        if (ema9 === null || ema21 === null || !price) {
            addLog(`Indikator belum siap untuk ${CONFIG.symbol}.`);
            return;
        }

        state.provider = provider;
        state.currentPrice = price;
        state.lastUpdate = new Date().toISOString();

        // 1. Cek TP / SL posisi terbuka (hanya untuk simbol yang sedang di-poll)
        for (let i = state.positions.length - 1; i >= 0; i--) {
            const p = state.positions[i];
            if (p.symbol !== CONFIG.symbol) continue;
            if (p.side === 'LONG' && price >= p.tpPrice) closePosition(p.id, price, 'TAKE PROFIT');
            else if (p.side === 'LONG' && price <= p.slPrice) closePosition(p.id, price, 'STOP LOSS');
            else if (p.side === 'SHORT' && price <= p.tpPrice) closePosition(p.id, price, 'TAKE PROFIT');
            else if (p.side === 'SHORT' && price >= p.slPrice) closePosition(p.id, price, 'STOP LOSS');
        }

        // 2. Analisis sinyal
        let signal = 'WAIT';
        let reason = `Netral (RSI: ${rsi.toFixed(1)})`;

        if (ema9 > ema21 && rsi > 45 && rsi < 68) {
            signal = 'LONG';
            reason = `Bullish EMA9 > EMA21, RSI ${rsi.toFixed(1)}`;
        } else if (ema9 < ema21 && rsi < 55 && rsi > 32) {
            signal = 'SHORT';
            reason = `Bearish EMA9 < EMA21, RSI ${rsi.toFixed(1)}`;
        }

        // 2b. Susun Prediksi & Rencana (Plan) Bot ke Depan
        const recent = closes.slice(-20);
        const support = Math.min(...recent);
        const resistance = Math.max(...recent);
        const trendDiffPct = ((ema9 - ema21) / ema21) * 100;
        const absTrend = Math.min(Math.abs(trendDiffPct) * 80, 35);

        let bias = 'NETRAL / SIDEWAYS';
        let confidence = 50;
        let targetPrice = price;
        let plan = `Harga bergerak di area konsolidasi ($${support.toFixed(2)} - $${resistance.toFixed(2)}). Bot menunggu breakout atau persilangan EMA9/EMA21.`;

        if (ema9 > ema21) {
            bias = rsi > 70 ? 'BULLISH (JENUH BELI)' : 'BULLISH';
            confidence = Math.min(95, Math.round(55 + absTrend + (rsi > 50 && rsi < 68 ? 10 : 0)));
            targetPrice = price * (1 + CONFIG.tpPct / 100);
            plan = rsi > 70
                ? `Trend naik tapi RSI jenuh beli (${rsi.toFixed(1)}). Bot bersiap menunggu koreksi ke sekitar $${ema9.toFixed(2)} sebelum entry LONG baru.`
                : `Rencana LONG: Target TP di $${targetPrice.toFixed(2)}, SL ketat di $${(price * (1 - CONFIG.slPct / 100)).toFixed(2)} selama harga bertahan di atas support $${support.toFixed(2)}.`;
        } else if (ema9 < ema21) {
            bias = rsi < 30 ? 'BEARISH (JENUH JUAL)' : 'BEARISH';
            confidence = Math.min(95, Math.round(55 + absTrend + (rsi < 50 && rsi > 32 ? 10 : 0)));
            targetPrice = price * (1 - CONFIG.tpPct / 100);
            plan = rsi < 30
                ? `Trend turun tapi RSI jenuh jual (${rsi.toFixed(1)}). Bot waspada pantulan naik di area support $${support.toFixed(2)} sebelum membuka SHORT baru.`
                : `Rencana SHORT: Target TP di $${targetPrice.toFixed(2)}, SL ketat di $${(price * (1 + CONFIG.slPct / 100)).toFixed(2)} selama harga tertahan di bawah resistance $${resistance.toFixed(2)}.`;
        }

        state.prediction = {
            bias,
            confidence,
            targetPrice,
            support,
            resistance,
            plan
        };

        state.lastSignal = signal;
        state.lastReason = reason;

        // 3. Buka posisi baru jika belum ada posisi & cooldown 15 detik
        if (signal !== 'WAIT' && state.positions.length === 0 && (Date.now() - state.lastTradeTime > 15000)) {
            openPosition(signal, price);
        }
    } catch (err) {
        addLog(`Peringatan: ${err.message}`);
    }
}

// ===========================
// ENDPOINT API UNTUK DASHBOARD
// ===========================
app.get('/api/status', (req, res) => {
    res.json({
        ok: true,
        config: CONFIG,
        state,
        stats: getAllPeriodStats(),
        historyCount: permanentHistory.length
    });
});

// Reset saldo & posisi saja, riwayat permanen TETAP TERSIMPAN
app.post('/api/reset-balance', (req, res) => {
    state.balance = CONFIG.initialBalance;
    state.positions = [];
    state.totalTrades = 0;
    state.winningTrades = 0;
    state.realizedPnlTotal = 0;
    addLog('Saldo direset ke $10,000.00 (arsip riwayat permanen tetap tersimpan).');
    saveState();
    res.json({ ok: true, state, stats: getAllPeriodStats() });
});

app.post('/api/toggle', (req, res) => {
    state.botActive = !state.botActive;
    addLog(state.botActive ? 'Bot DIAKTIFKAN via API.' : 'Bot DIHENTIKAN via API.');
    saveState();
    res.json({ ok: true, botActive: state.botActive });
});

// Ganti pair & pengaturan bot langsung dari dashboard
app.post('/api/config', (req, res) => {
    const { symbol, marginPerTrade, leverage, tpPct, slPct, mode } = req.body || {};
    if (symbol && ['BTC', 'ETH', 'SOL', 'BNB'].includes(String(symbol).toUpperCase())) {
        CONFIG.symbol = String(symbol).toUpperCase();
        addLog(`Pair bot diubah ke ${CONFIG.symbol}/USDT.`);
    }
    if (Number(marginPerTrade) > 0) CONFIG.marginPerTrade = Number(marginPerTrade);
    if (Number(leverage) > 0) CONFIG.leverage = Number(leverage);
    if (Number(tpPct) > 0) CONFIG.tpPct = Number(tpPct);
    if (Number(slPct) > 0) CONFIG.slPct = Number(slPct);
    if (mode) CONFIG.mode = String(mode);
    saveState();
    res.json({ ok: true, config: CONFIG });
});

app.get('/', (req, res) => {
    const indexPath = path.join(__dirname, 'index.html');
    if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
    } else {
        res.send(`CryptoBot Pro 24/7 Server AKTIF! Cek status di <a href="/api/status">/api/status</a>`);
    }
});

// Mulai server & loop bot
loadState();
loadHistory();
setInterval(botTick, CONFIG.pollIntervalMs);
botTick();

app.listen(PORT, () => {
    addLog(`Server berjalan di port ${PORT}`);
});
