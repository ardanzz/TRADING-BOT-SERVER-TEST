// ... existing code ...
const PORT = process.env.PORT || 3000;
const STATE_FILE = path.join(__dirname, 'bot_state.json');
const HISTORY_FILE = path.join(__dirname, 'trade_history.json');

// Konfigurasi default bot
// ... existing code ...
function saveState() {
    try {
        fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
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
// ... existing code ...
    state.history.unshift({
        time: new Date().toISOString(),
        symbol: pos.symbol,
        side: pos.side,
        entryPrice: pos.entryPrice,
        exitPrice: currentPrice,
        reason,
        pnl
    });
    if (state.history.length > 50) state.history.pop();

    // Simpan juga ke arsip permanen (tidak akan hilang walau saldo direset)
    permanentHistory.unshift({
        time: new Date().toISOString(),
        symbol: pos.symbol,
        side: pos.side,
        entryPrice: pos.entryPrice,
        exitPrice: currentPrice,
        reason,
        pnl
    });
    saveHistory();

    state.positions.splice(idx, 1);

    addLog(`TUTUP ${pos.side} ${pos.symbol} (${reason}) @ $${currentPrice.toFixed(2)} | PnL: $${pnl.toFixed(2)}`);
    saveState();
}

async function botTick() {
// ... existing code ...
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

// app.get('/', (req, res) => { ... });
// ... existing code ...
// Mulai server & loop bot
loadState();
loadHistory();
setInterval(botTick, CONFIG.pollIntervalMs);
botTick();

app.listen(PORT, () => {
    addLog(`Server berjalan di port ${PORT}`);
});
