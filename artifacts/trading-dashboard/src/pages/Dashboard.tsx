import React, { useEffect, useRef, useState } from "react";
import { WalletSettings } from "@/components/WalletSettings";
import { 
  useGetBotStatus, 
  useGetMarkets, 
  useGetTrades, 
  useGetBotLogs, 
  useGetAnalysis, 
  useGetPositions,
  useStartBot,
  useStopBot,
  useRunSimulation,
  useRunRealBacktest,
  getGetBotStatusQueryKey
} from "@workspace/api-client-react";
import type { SimulationResult, RealBacktestResult } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { AreaChart, Area, ResponsiveContainer, YAxis, Tooltip, XAxis } from "recharts";
import { format } from "date-fns";
import { Activity, Power, Square, Terminal, Cpu, Target, Database, BarChart2, Zap, X, RotateCcw, Globe, Radio } from "lucide-react";
import { useTradingWebSocket } from "@/hooks/use-trading-ws";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

// Hook: session uptime timer
function useSessionTimer(startedAt: string | null | undefined, isRunning: boolean) {
  const [elapsed, setElapsed] = useState("00:00:00");
  useEffect(() => {
    if (!isRunning || !startedAt) { setElapsed("00:00:00"); return; }
    const update = () => {
      const diff = Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000);
      const h = Math.floor(diff / 3600).toString().padStart(2, "0");
      const m = Math.floor((diff % 3600) / 60).toString().padStart(2, "0");
      const s = (diff % 60).toString().padStart(2, "0");
      setElapsed(`${h}:${m}:${s}`);
    };
    update();
    const t = setInterval(update, 1000);
    return () => clearInterval(t);
  }, [startedAt, isRunning]);
  return elapsed;
}

// Component for the simulated terminal log feed
function LogFeed() {
  const { data: logs = [] } = useGetBotLogs({ limit: 100 }, { query: { refetchInterval: 5000 } });
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [logs]);

  const getLogColor = (level: string) => {
    switch(level) {
      case "TRADE": return "text-primary text-glow";
      case "ERROR": return "text-destructive text-glow-red";
      case "WARN": return "text-warning text-glow-yellow";
      case "AI": return "text-info text-glow-cyan";
      default: return "text-muted-foreground";
    }
  };

  return (
    <div className="flex flex-col h-full overflow-hidden border border-border bg-card/50 box-glow relative">
      <div className="h-8 border-b border-border bg-secondary/80 flex items-center px-3 sticky top-0 z-10">
        <Terminal className="w-4 h-4 mr-2 text-primary" />
        <span className="text-xs tracking-widest text-primary/80">EVENT_STREAM.log</span>
      </div>
      <div ref={scrollRef} className="flex-1 overflow-y-auto p-2 space-y-1 font-mono text-[10px] sm:text-xs">
        {[...logs].reverse().map((log) => (
          <div key={log.id} className="flex items-start break-words opacity-90 hover:opacity-100 transition-opacity">
            <span className="text-muted-foreground shrink-0 mr-2">[{format(new Date(log.timestamp), 'HH:mm:ss')}]</span>
            <span className={cn("shrink-0 w-12 font-bold", getLogColor(log.level))}>{log.level}</span>
            <span className={cn("ml-2", log.level === 'TRADE' ? 'text-primary' : 'text-foreground/80')}>{log.message}</span>
            {log.data && <span className="ml-2 text-muted-foreground">({log.data})</span>}
          </div>
        ))}
        {logs.length === 0 && (
          <div className="text-muted-foreground italic">No logs generated yet...</div>
        )}
      </div>
    </div>
  );
}

// Sparkline for individual market cards
function MarketSparkline({ history }: { history: number[] }) {
  const data = history.map((val, i) => ({ t: i, v: val }));
  const latest = history[history.length - 1] || 0;
  
  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={data} margin={{ top: 0, right: 0, bottom: 0, left: 0 }}>
        <defs>
          <linearGradient id="colorPrice" x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%" stopColor="#00ff41" stopOpacity={0.3}/>
            <stop offset="95%" stopColor="#00ff41" stopOpacity={0}/>
          </linearGradient>
        </defs>
        <YAxis domain={[0, 1]} hide />
        <Area type="stepAfter" dataKey="v" stroke="#00ff41" strokeWidth={1} fill="url(#colorPrice)" isAnimationActive={false} />
      </AreaChart>
    </ResponsiveContainer>
  );
}

// Track historical P&L for chart
function usePnlHistory(currentPnl: number | undefined) {
  const [history, setHistory] = useState<{time: string, pnl: number}[]>([]);

  useEffect(() => {
    if (currentPnl !== undefined) {
      setHistory(prev => {
        const now = format(new Date(), 'HH:mm:ss');
        if (prev.length === 0 || prev[prev.length - 1].pnl !== currentPnl) {
          return [...prev, { time: now, pnl: currentPnl }].slice(-60); // keep last 60 points
        }
        return prev;
      });
    }
  }, [currentPnl]);

  return history;
}

export default function Dashboard() {
  const queryClient = useQueryClient();
  useTradingWebSocket(); // Setup live websocket
  
  // Queries
  const { data: status } = useGetBotStatus({ query: { refetchInterval: 3000 } });
  const { data: markets = [] } = useGetMarkets({ query: { refetchInterval: 5000 } });
  const { data: trades = [] } = useGetTrades({ limit: 50 }, { query: { refetchInterval: 5000 } });
  const { data: positions = [] } = useGetPositions({ query: { refetchInterval: 5000 } });
  const { data: analysis = [] } = useGetAnalysis({ query: { refetchInterval: 10000 } });

  // Simulation state
  const [simResult, setSimResult] = useState<SimulationResult | null>(null);
  const [showSimResult, setShowSimResult] = useState(false);
  const [simBalance, setSimBalance] = useState<string>("100");

  // Real backtest state
  const [realResult, setRealResult] = useState<RealBacktestResult | null>(null);
  const [showRealResult, setShowRealResult] = useState(false);
  const [backtestDays, setBacktestDays] = useState<7 | 30>(30);

  // Mutations
  const { mutate: startBot, isPending: isStarting } = useStartBot({
    mutation: { onSuccess: () => queryClient.invalidateQueries({ queryKey: getGetBotStatusQueryKey() }) }
  });
  const { mutate: stopBot, isPending: isStopping } = useStopBot({
    mutation: { onSuccess: () => queryClient.invalidateQueries({ queryKey: getGetBotStatusQueryKey() }) }
  });

  const [liveMode, setLiveMode] = useState(false);
  const [isTogglingMode, setIsTogglingMode] = useState(false);
  const [liveMarketsCount, setLiveMarketsCount] = useState(0);

  const toggleLiveMode = async () => {
    if (status?.running) return;
    setIsTogglingMode(true);
    try {
      if (liveMode) {
        await fetch("/api/bot/mode/sim", { method: "POST" });
        setLiveMode(false);
        setLiveMarketsCount(0);
      } else {
        const res = await fetch("/api/bot/mode/live", { method: "POST" });
        const data = await res.json() as { success: boolean; marketsLoaded?: number; error?: string };
        if (data.success) {
          setLiveMode(true);
          setLiveMarketsCount(data.marketsLoaded ?? 0);
          queryClient.invalidateQueries({ queryKey: getGetBotStatusQueryKey() });
        } else {
          alert(`Failed to enable live mode: ${data.error}`);
        }
      }
    } finally {
      setIsTogglingMode(false);
    }
  };

  const [isResetting, setIsResetting] = useState(false);
  const resetBot = async (balance = 100) => {
    setIsResetting(true);
    try {
      await fetch("/api/bot/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ balance }),
      });
      queryClient.invalidateQueries({ queryKey: getGetBotStatusQueryKey() });
    } finally {
      setIsResetting(false);
    }
  };
  const { mutate: runSimulation, isPending: isSimulating } = useRunSimulation({
    mutation: {
      onSuccess: (data) => {
        setSimResult(data);
        setShowSimResult(true);
        queryClient.invalidateQueries({ queryKey: getGetBotStatusQueryKey() });
      }
    }
  });

  const { mutate: runBacktest, isPending: isBacktesting } = useRunRealBacktest({
    mutation: {
      onSuccess: (data) => {
        setRealResult(data);
        setShowRealResult(true);
      }
    }
  });

  const pnlHistory = usePnlHistory(status?.pnl);

  const isRunning = status?.running || false;
  const sessionTimer = useSessionTimer(status?.startedAt, isRunning);

  return (
    <div className="h-screen w-screen bg-background text-foreground font-mono flex flex-col crt selection:bg-primary selection:text-black">
      <div className="scanline" />
      
      {/* HEADER */}
      <header className="h-14 border-b border-border bg-secondary flex items-center justify-between px-4 sm:px-6 shrink-0 z-10 box-glow">
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2 text-primary font-display font-bold text-xl tracking-wider text-glow">
            <Activity className="w-5 h-5" />
            OMNI_TRADE_OS
          </div>
          <div className="hidden md:flex items-center gap-2 ml-8 border-l border-border pl-8">
            <span className="text-muted-foreground text-xs uppercase">System Status:</span>
            {isRunning ? (
              <span className="flex items-center text-primary text-xs font-bold text-glow blink">
                <span className="w-2 h-2 rounded-full bg-primary mr-2 animate-pulse" />
                ONLINE & TRADING
              </span>
            ) : (
              <span className="flex items-center text-warning text-xs font-bold text-glow-yellow">
                <span className="w-2 h-2 rounded-full bg-warning mr-2" />
                STANDBY
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-4">
          {isRunning && (
            <div className="hidden md:flex flex-col items-end mr-2">
              <span className="text-[10px] text-muted-foreground uppercase">Session Time</span>
              <span className="font-bold text-sm leading-none text-info text-glow-cyan tracking-widest">{sessionTimer}</span>
            </div>
          )}
          <div className="hidden sm:flex flex-col items-end mr-4">
            <span className="text-[10px] text-muted-foreground uppercase">Session P&L</span>
            <span className={cn("font-bold text-lg leading-none", (status?.pnl ?? 0) >= 0 ? "text-primary text-glow" : "text-destructive text-glow-red")}>
              {(status?.pnl ?? 0) >= 0 ? '+' : ''}${(status?.pnl ?? 0).toFixed(2)}
            </span>
          </div>

          {!isRunning && (
            <Button
              variant="outline"
              size="sm"
              onClick={toggleLiveMode}
              disabled={isTogglingMode || isRunning}
              className={cn(
                "font-bold gap-2 text-xs",
                liveMode
                  ? "border-cyan-400 text-cyan-300 hover:bg-cyan-500/10 animate-pulse"
                  : "border-border text-muted-foreground hover:text-foreground"
              )}
              title={liveMode ? `LIVE: ${liveMarketsCount} real markets — click to switch to simulation` : "Switch to real Polymarket data (paper trading)"}
            >
              {isTogglingMode ? (
                <Radio className="w-3 h-3 animate-spin" />
              ) : liveMode ? (
                <Globe className="w-3 h-3" />
              ) : (
                <Radio className="w-3 h-3" />
              )}
              {isTogglingMode ? "LOADING..." : liveMode ? `LIVE [${liveMarketsCount}]` : "SIM MODE"}
            </Button>
          )}

          {!isRunning && (
            <div className="hidden sm:flex items-center gap-2">
              {/* Synthetic sim */}
              <div className="flex items-center gap-1">
                <span className="text-[10px] text-muted-foreground">$</span>
                <input
                  type="number"
                  min="10"
                  max="1000000"
                  value={simBalance}
                  onChange={e => setSimBalance(e.target.value)}
                  disabled={isSimulating || isBacktesting}
                  className="w-20 h-8 bg-background border border-yellow-500/30 text-yellow-300 text-xs font-mono px-2 focus:outline-none focus:border-yellow-400 rounded-none"
                  placeholder="100"
                />
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => runSimulation({ trades: 1000, startBalance: parseFloat(simBalance) || 100 })}
                  disabled={isSimulating || isBacktesting || isRunning}
                  className="font-bold gap-1 text-xs border-yellow-500/40 text-yellow-400 hover:bg-yellow-500/10 hover:border-yellow-400"
                >
                  <Zap className={cn("w-3 h-3", isSimulating && "animate-spin")} />
                  {isSimulating ? "..." : "SIM"}
                </Button>
              </div>

              {/* Real Polymarket backtest */}
              <div className="flex items-center gap-1">
                <button
                  className={cn("text-[10px] px-1.5 py-0.5 border transition-colors", backtestDays === 7 ? "border-cyan-400 text-cyan-300 bg-cyan-500/10" : "border-border text-muted-foreground hover:border-cyan-500/40")}
                  onClick={() => setBacktestDays(7)}
                  disabled={isBacktesting}
                  title="7-day backtest"
                >7D</button>
                <button
                  className={cn("text-[10px] px-1.5 py-0.5 border transition-colors", backtestDays === 30 ? "border-cyan-400 text-cyan-300 bg-cyan-500/10" : "border-border text-muted-foreground hover:border-cyan-500/40")}
                  onClick={() => setBacktestDays(30)}
                  disabled={isBacktesting}
                  title="30-day backtest"
                >30D</button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => runBacktest({ startBalance: parseFloat(simBalance) || 100, historyDays: backtestDays })}
                  disabled={isSimulating || isBacktesting || isRunning}
                  className="font-bold gap-1 text-xs border-cyan-500/40 text-cyan-400 hover:bg-cyan-500/10 hover:border-cyan-400"
                >
                  <Database className={cn("w-3 h-3", isBacktesting && "animate-spin")} />
                  {isBacktesting ? "FETCHING..." : "REAL DATA"}
                </Button>
              </div>
            </div>
          )}

          {isRunning ? (
            <Button variant="destructive" size="sm" onClick={() => stopBot()} disabled={isStopping} className="font-bold tracking-widest gap-2">
              <Square className="w-4 h-4 fill-current" />
              HALT
            </Button>
          ) : (
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => { if (confirm("Reset balance to $100 and clear all stats?")) resetBot(100); }}
                disabled={isResetting || isStarting}
                className="font-bold gap-2 border-orange-500/50 text-orange-400 hover:bg-orange-500/10 hover:text-orange-300"
                title="Reset balance to $100"
              >
                <RotateCcw className="w-4 h-4" />
                {isResetting ? "RESETTING…" : "RESET $100"}
              </Button>
              <Button variant="cyber" size="sm" onClick={() => startBot()} disabled={isStarting} className="font-bold gap-2">
                <Power className="w-4 h-4" />
                INITIALIZE
              </Button>
            </div>
          )}
        </div>
      </header>

      {/* SIMULATION RESULTS OVERLAY */}
      {showSimResult && simResult && (
        <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4" onClick={() => setShowSimResult(false)}>
          <div className="border border-yellow-500/60 bg-background max-w-lg w-full p-6 font-mono relative box-glow" onClick={e => e.stopPropagation()}>
            <button className="absolute top-3 right-3 text-muted-foreground hover:text-foreground" onClick={() => setShowSimResult(false)}>
              <X className="w-4 h-4" />
            </button>

            <div className="flex items-center justify-between mb-5">
              <div className="flex items-center gap-2">
                <Zap className="w-5 h-5 text-yellow-400" />
                <span className="text-yellow-400 font-bold tracking-widest text-sm">SIMULATION_COMPLETE</span>
              </div>
              <span className="text-[10px] text-muted-foreground border border-border px-2 py-1">
                DEPOSIT: ${(simResult.finalBalance - simResult.totalPnl).toFixed(2)}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs mb-5">
              <div className="border border-border bg-secondary/30 p-3">
                <div className="text-muted-foreground mb-1">TOTAL TRADES</div>
                <div className="text-2xl font-bold text-primary text-glow">{simResult.totalTrades.toLocaleString()}</div>
              </div>
              <div className="border border-border bg-secondary/30 p-3">
                <div className="text-muted-foreground mb-1">TOTAL P&L</div>
                <div className={cn("text-2xl font-bold", simResult.totalPnl >= 0 ? "text-primary text-glow" : "text-destructive text-glow-red")}>
                  {simResult.totalPnl >= 0 ? "+" : ""}{simResult.totalPnl.toFixed(2)}$
                </div>
              </div>
              <div className="border border-border bg-secondary/30 p-3">
                <div className="text-muted-foreground mb-1">WIN RATE</div>
                <div className={cn("text-xl font-bold", simResult.winRate >= 0.5 ? "text-primary" : "text-warning")}>
                  {(simResult.winRate * 100).toFixed(1)}%
                </div>
              </div>
              <div className="border border-border bg-secondary/30 p-3">
                <div className="text-muted-foreground mb-1">FINAL BALANCE</div>
                <div className="text-xl font-bold text-foreground">${simResult.finalBalance.toFixed(2)}</div>
              </div>
              <div className="border border-border bg-secondary/30 p-3">
                <div className="text-muted-foreground mb-1">SHARPE RATIO</div>
                <div className={cn("text-xl font-bold", simResult.sharpe >= 1 ? "text-primary" : "text-muted-foreground")}>
                  {simResult.sharpe.toFixed(3)}
                </div>
              </div>
              <div className="border border-border bg-secondary/30 p-3">
                <div className="text-muted-foreground mb-1">MAX DRAWDOWN</div>
                <div className={cn("text-xl font-bold", simResult.maxDrawdown < 0.1 ? "text-primary" : "text-destructive")}>
                  {(simResult.maxDrawdown * 100).toFixed(1)}%
                </div>
              </div>
              <div className="border border-border bg-secondary/30 p-3">
                <div className="text-muted-foreground mb-1">BEST TRADE</div>
                <div className="text-xl font-bold text-primary">+${simResult.bestTrade.toFixed(2)}</div>
              </div>
              <div className="border border-border bg-secondary/30 p-3">
                <div className="text-muted-foreground mb-1">WORST TRADE</div>
                <div className="text-xl font-bold text-destructive">${simResult.worstTrade.toFixed(2)}</div>
              </div>
            </div>

            <div className="text-[10px] text-muted-foreground border-t border-border pt-3 flex justify-between">
              <span>Wins: {simResult.wins} / Losses: {simResult.losses}</span>
              <span>Completed in {simResult.durationMs}ms</span>
            </div>
          </div>
        </div>
      )}

      {/* REAL BACKTEST RESULTS OVERLAY */}
      {showRealResult && realResult && (
        <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4" onClick={() => setShowRealResult(false)}>
          <div className="border border-cyan-500/60 bg-background max-w-2xl w-full max-h-[85vh] overflow-y-auto p-6 font-mono relative" onClick={e => e.stopPropagation()}>
            <button className="absolute top-3 right-3 text-muted-foreground hover:text-foreground" onClick={() => setShowRealResult(false)}>
              <X className="w-4 h-4" />
            </button>

            <div className="flex items-center justify-between mb-5">
              <div className="flex items-center gap-2">
                <Database className="w-5 h-5 text-cyan-400" />
                <span className="text-cyan-400 font-bold tracking-widest text-sm">REAL_MARKET_BACKTEST</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[10px] text-muted-foreground border border-border px-2 py-1">
                  {realResult.historyDays}D HISTORY
                </span>
                <span className="text-[10px] text-cyan-500/70 border border-cyan-500/20 px-2 py-1">
                  {realResult.marketsAnalyzed} MKTS · 2% FEE
                </span>
              </div>
            </div>

            {/* Summary stats — 3×2 grid */}
            <div className="grid grid-cols-3 gap-2 text-xs mb-3">
              <div className="border border-border bg-secondary/30 p-2">
                <div className="text-muted-foreground mb-1">TOTAL TRADES</div>
                <div className="text-xl font-bold text-cyan-400">{realResult.totalTrades.toLocaleString()}</div>
              </div>
              <div className="border border-border bg-secondary/30 p-2">
                <div className="text-muted-foreground mb-1">NET P&L</div>
                <div className={cn("text-xl font-bold", realResult.totalPnl >= 0 ? "text-primary text-glow" : "text-destructive text-glow-red")}>
                  {realResult.totalPnl >= 0 ? "+" : ""}{realResult.totalPnl.toFixed(2)}$
                </div>
              </div>
              <div className="border border-border bg-secondary/30 p-2">
                <div className="text-muted-foreground mb-1">WIN RATE</div>
                <div className={cn("text-xl font-bold", realResult.winRate >= 0.5 ? "text-primary" : "text-warning")}>
                  {(realResult.winRate * 100).toFixed(1)}%
                </div>
              </div>
              <div className="border border-border bg-secondary/30 p-2">
                <div className="text-muted-foreground mb-1">SHARPE</div>
                <div className={cn("text-xl font-bold", realResult.sharpe >= 1 ? "text-primary" : "text-muted-foreground")}>
                  {realResult.sharpe.toFixed(2)}
                </div>
              </div>
              <div className="border border-border bg-secondary/30 p-2">
                <div className="text-muted-foreground mb-1">MAX DD</div>
                <div className={cn("text-xl font-bold", realResult.maxDrawdown < 0.1 ? "text-primary" : "text-destructive")}>
                  {(realResult.maxDrawdown * 100).toFixed(1)}%
                </div>
              </div>
              <div className="border border-border bg-secondary/30 p-2">
                <div className="text-muted-foreground mb-1">FINAL BAL</div>
                <div className="text-xl font-bold text-foreground">${realResult.finalBalance.toFixed(2)}</div>
              </div>
            </div>

            {/* Secondary stats row */}
            <div className="grid grid-cols-3 gap-2 text-[10px] mb-4">
              <div className="border border-border/50 bg-secondary/20 px-2 py-1.5 flex justify-between">
                <span className="text-muted-foreground">FEES PAID</span>
                <span className="text-destructive font-bold">-${(realResult.totalFees ?? 0).toFixed(2)}</span>
              </div>
              <div className="border border-border/50 bg-secondary/20 px-2 py-1.5 flex justify-between">
                <span className="text-muted-foreground">ADVERSE SEL</span>
                <span className="text-warning font-bold">{realResult.adverseSelectionEvents ?? 0} hits</span>
              </div>
              <div className="border border-border/50 bg-secondary/20 px-2 py-1.5 flex justify-between">
                <span className="text-muted-foreground">BEST TRADE</span>
                <span className="text-primary font-bold">+${realResult.bestTrade.toFixed(2)}</span>
              </div>
            </div>

            {/* Per-market breakdown */}
            <div className="text-[10px] text-cyan-400/70 uppercase tracking-widest mb-2 border-b border-border pb-1">
              Per-Market Breakdown (sorted by trades)
            </div>
            <div className="space-y-1">
              {realResult.markets.filter(m => m.trades > 0).map((m, i) => (
                <div key={i} className="flex items-center gap-2 text-[10px] border border-border/40 bg-secondary/20 px-2 py-1.5 hover:bg-secondary/40 transition-colors">
                  <span className="text-muted-foreground shrink-0 w-5">{i + 1}.</span>
                  <span className="flex-1 truncate" title={m.question}>{m.question}</span>
                  <span className="shrink-0 text-muted-foreground w-10 text-right">{m.trades}T</span>
                  <span className={cn("shrink-0 w-8 text-right", m.wins / Math.max(m.trades,1) >= 0.5 ? "text-primary" : "text-warning")}>
                    {m.trades > 0 ? ((m.wins / m.trades) * 100).toFixed(0) : 0}%
                  </span>
                  <span className={cn("shrink-0 w-16 text-right font-bold", m.pnl >= 0 ? "text-primary" : "text-destructive")}>
                    {m.pnl >= 0 ? "+" : ""}{m.pnl.toFixed(2)}$
                  </span>
                  <span className="shrink-0 text-orange-500/70 w-14 text-right">
                    -{(m.fees ?? 0).toFixed(2)}$
                  </span>
                </div>
              ))}
            </div>

            <div className="text-[10px] text-muted-foreground border-t border-border pt-3 mt-3 flex justify-between">
              <span>{realResult.dataSource}</span>
              <span>{realResult.durationMs}ms</span>
            </div>
          </div>
        </div>
      )}

      {/* MAIN LAYOUT */}
      <div className="flex-1 flex flex-col lg:flex-row overflow-hidden p-2 gap-2">
        
        {/* LEFT PANEL: Logs */}
        <aside className="w-full lg:w-72 xl:w-80 flex-shrink-0 flex flex-col h-48 lg:h-full">
          <LogFeed />
        </aside>

        {/* CENTER PANEL: Markets, Chart, Trades */}
        <main className="flex-1 flex flex-col min-w-0 h-full gap-2">
          
          {/* Top: Market Cards Grid */}
          <div className="h-36 sm:h-48 border border-border bg-card/30 p-2 overflow-x-auto flex gap-2 shrink-0 custom-scrollbar box-glow relative">
            <div className="absolute top-0 right-0 bg-secondary/80 px-2 py-0.5 text-[9px] text-muted-foreground border-b border-l border-border z-10">
              ACTIVE_MARKETS
            </div>
            {markets.map(market => (
              <div key={market.id} className="w-48 sm:w-56 shrink-0 border border-border bg-background flex flex-col overflow-hidden group hover:border-primary/50 transition-colors">
                <div className="p-2 border-b border-border bg-secondary/50 flex-1 flex flex-col justify-between">
                  <div className="text-[10px] sm:text-xs font-bold leading-tight line-clamp-2 mb-1" title={market.question}>
                    {market.question}
                  </div>
                  <div className="flex justify-between items-center mt-auto">
                    <Badge variant="outline" className="text-[9px] px-1 py-0 h-4 border-primary/30 text-primary/70">{market.category}</Badge>
                    <span className="text-[10px] text-muted-foreground">${(market.volume/1000).toFixed(0)}k Vol</span>
                  </div>
                </div>
                <div className="h-12 relative border-b border-border bg-black/40">
                  <MarketSparkline history={market.priceHistory} />
                  <div className="absolute inset-0 flex items-center justify-between px-2 pointer-events-none">
                     <div className="bg-background/80 px-1 border border-border text-[10px] font-bold">Y: {(market.yesPrice*100).toFixed(1)}</div>
                     <div className="bg-background/80 px-1 border border-border text-[10px] font-bold text-muted-foreground">N: {(market.noPrice*100).toFixed(1)}</div>
                  </div>
                </div>
                <div className="h-1 flex">
                  <div className="bg-primary h-full transition-all duration-500" style={{ width: `${market.yesPrice * 100}%` }} />
                  <div className="bg-destructive/50 h-full flex-1 transition-all duration-500" />
                </div>
              </div>
            ))}
            {markets.length === 0 && <div className="m-auto text-muted-foreground animate-pulse text-sm">Awaiting market sync...</div>}
          </div>

          {/* Middle: P&L Chart */}
          <div className="flex-1 border border-border bg-card/30 min-h-0 flex flex-col relative box-glow">
            <div className="h-8 border-b border-border bg-secondary/80 flex items-center justify-between px-3 shrink-0">
              <div className="flex items-center text-xs tracking-widest text-primary/80">
                <BarChart2 className="w-4 h-4 mr-2" />
                PERFORMANCE_METRICS
              </div>
              {isRunning && <div className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />}
            </div>
            <div className="flex-1 p-2 min-h-0">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={pnlHistory}>
                  <defs>
                    <linearGradient id="pnlG" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#00ff41" stopOpacity={0.4}/>
                      <stop offset="95%" stopColor="#00ff41" stopOpacity={0}/>
                    </linearGradient>
                  </defs>
                  <Tooltip 
                    contentStyle={{ backgroundColor: '#020502', borderColor: '#0a300a', fontFamily: 'monospace', fontSize: '12px' }}
                    itemStyle={{ color: '#00ff41' }}
                  />
                  <Area type="stepAfter" dataKey="pnl" stroke="#00ff41" strokeWidth={2} fill="url(#pnlG)" isAnimationActive={false} />
                </AreaChart>
              </ResponsiveContainer>
              {pnlHistory.length === 0 && (
                <div className="absolute inset-0 flex items-center justify-center text-muted-foreground text-xs pointer-events-none">
                  Insufficient data for visualization...
                </div>
              )}
            </div>
          </div>

          {/* Bottom: Trades */}
          <div className="h-48 sm:h-56 lg:h-64 border border-border bg-card/50 flex flex-col shrink-0 box-glow relative">
            <div className="h-8 border-b border-border bg-secondary/80 flex items-center px-3 shrink-0 sticky top-0">
              <Database className="w-4 h-4 mr-2 text-primary" />
              <span className="text-xs tracking-widest text-primary/80">TRANSACTION_LEDGER</span>
            </div>
            <div className="flex-1 overflow-auto">
              <table className="w-full text-left border-collapse text-[10px] sm:text-xs">
                <thead className="sticky top-0 bg-card/90 backdrop-blur border-b border-border z-10 text-muted-foreground">
                  <tr>
                    <th className="p-2 font-normal">TIME</th>
                    <th className="p-2 font-normal">MARKET</th>
                    <th className="p-2 font-normal">ACTION</th>
                    <th className="p-2 font-normal text-right">PRICE</th>
                    <th className="p-2 font-normal text-right">SIZE</th>
                    <th className="p-2 font-normal text-right">P&L</th>
                  </tr>
                </thead>
                <tbody>
                  {trades.map((trade) => (
                    <tr key={trade.id} className="border-b border-border/50 hover:bg-secondary/50 transition-colors">
                      <td className="p-2 text-muted-foreground whitespace-nowrap">{format(new Date(trade.timestamp), 'HH:mm:ss')}</td>
                      <td className="p-2 truncate max-w-[120px] sm:max-w-[200px]" title={trade.marketQuestion}>{trade.marketQuestion}</td>
                      <td className="p-2">
                        <span className={cn("px-1 border font-bold", trade.side === 'BUY' ? "border-primary/50 text-primary" : "border-destructive/50 text-destructive")}>
                          {trade.side} {trade.outcome}
                        </span>
                      </td>
                      <td className="p-2 text-right">{(trade.price * 100).toFixed(1)}¢</td>
                      <td className="p-2 text-right text-foreground/80">{trade.size}</td>
                      <td className={cn("p-2 text-right font-bold", trade.pnl > 0 ? "text-primary text-glow" : trade.pnl < 0 ? "text-destructive text-glow-red" : "text-muted-foreground")}>
                        {trade.pnl > 0 ? '+' : ''}{trade.pnl !== 0 ? `$${trade.pnl.toFixed(2)}` : '0.00'}
                      </td>
                    </tr>
                  ))}
                  {trades.length === 0 && (
                    <tr>
                      <td colSpan={6} className="p-4 text-center text-muted-foreground italic">No transactions recorded in current session.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </main>

        {/* RIGHT PANEL: Stats, Positions, AI */}
        <aside className="w-full lg:w-72 xl:w-80 flex-shrink-0 flex flex-col gap-2 h-[800px] lg:h-auto">
          
          {/* Stats Grid */}
          <div className="grid grid-cols-2 gap-2 shrink-0">
            <StatCard label="BALANCE" value={`$${(status?.balance ?? 10000).toFixed(2)}`} />
            <StatCard label="WIN RATE" value={`${((status?.winRate ?? 0) * 100).toFixed(1)}%`} highlight={true} />
            <StatCard label="SHARPE" value={(status?.sharpe ?? 0).toFixed(2)} />
            <StatCard label="TOTAL TRADES" value={status?.totalTrades ?? 0} />
            <StatCard label="CLAUDE CALLS" value={status?.claudeCallsTotal ?? 0} />
            <StatCard label="TOKENS USED" value={(status?.totalTokensUsed ?? 0).toLocaleString()} />
          </div>

          {/* Positions */}
          <div className="h-48 border border-border bg-card/50 flex flex-col shrink-0 box-glow relative">
            <div className="h-8 border-b border-border bg-secondary/80 flex items-center px-3 shrink-0">
              <Target className="w-4 h-4 mr-2 text-primary" />
              <span className="text-xs tracking-widest text-primary/80">ACTIVE_POSITIONS</span>
            </div>
            <div className="flex-1 overflow-auto">
              {positions.length > 0 ? (
                <div className="flex flex-col gap-1 p-2">
                  {positions.filter(p => p.shares > 0).map((pos, idx) => (
                    <div key={idx} className="border border-border/50 bg-background p-2 text-xs">
                      <div className="truncate text-primary/80 mb-1" title={pos.marketQuestion}>{pos.marketQuestion}</div>
                      <div className="flex justify-between items-center mt-1">
                        <Badge variant="outline" className="text-[10px] py-0">{pos.shares} {pos.outcome}</Badge>
                        <div className="flex gap-2 text-[10px]">
                          <span className="text-muted-foreground">Avg: {(pos.avgPrice*100).toFixed(1)}¢</span>
                          <span className={cn("font-bold", pos.unrealizedPnl >= 0 ? "text-primary" : "text-destructive")}>
                            {pos.unrealizedPnl >= 0 ? '+' : ''}{pos.unrealizedPnl.toFixed(2)}
                          </span>
                        </div>
                      </div>
                    </div>
                  ))}
                  {positions.filter(p => p.shares > 0).length === 0 && (
                    <div className="text-center text-muted-foreground text-xs mt-4">No open positions.</div>
                  )}
                </div>
              ) : (
                <div className="flex h-full items-center justify-center text-muted-foreground text-xs">Empty portfolio.</div>
              )}
            </div>
          </div>

          {/* AI Analysis Feed */}
          <div className="flex-1 border border-border bg-card/50 flex flex-col min-h-0 box-glow relative">
            <div className="h-8 border-b border-border bg-secondary/80 flex items-center px-3 shrink-0 sticky top-0">
              <Cpu className="w-4 h-4 mr-2 text-info" />
              <span className="text-xs tracking-widest text-info/80">CLAUDE_NEURAL_NET</span>
            </div>
            <div className="flex-1 overflow-y-auto p-2 space-y-2">
              {analysis.map(item => (
                <div key={item.id} className="border border-border/50 bg-background/50 p-2 text-[10px] sm:text-xs">
                  <div className="flex justify-between items-start mb-1">
                    <span className="text-muted-foreground truncate mr-2" title={item.marketQuestion}>{item.marketQuestion}</span>
                    <Badge variant={item.action === 'POST_ORDERS' ? 'default' : 'warning'} className="text-[9px] py-0 shrink-0">
                      {item.action}
                    </Badge>
                  </div>
                  <p className="text-foreground/80 leading-relaxed mb-2 break-words border-l-2 border-info/50 pl-2 py-0.5">
                    {item.reasoning}
                  </p>
                  <div className="flex items-center justify-between bg-black/40 p-1 border border-border/30">
                    <span className="text-muted-foreground">CONF: {(item.confidence * 100).toFixed(0)}%</span>
                    {item.action === 'POST_ORDERS' && (
                      <span className="text-primary font-bold">
                        B: {(item.bid! * 100).toFixed(1)}¢ | A: {(item.ask! * 100).toFixed(1)}¢ [{item.size}]
                      </span>
                    )}
                  </div>
                </div>
              ))}
              {analysis.length === 0 && (
                <div className="text-center text-muted-foreground italic text-xs mt-4">Awaiting neural net analysis...</div>
              )}
            </div>
          </div>

          {/* Wallet Settings */}
          <WalletSettings />
        </aside>

      </div>
    </div>
  );
}

// Reusable mini stat card
function StatCard({ label, value, highlight = false }: { label: string, value: string | number, highlight?: boolean }) {
  return (
    <div className="border border-border bg-card/30 p-2 flex flex-col items-center justify-center text-center hover:bg-secondary/40 transition-colors">
      <span className="text-[10px] text-muted-foreground tracking-wider mb-1">{label}</span>
      <span className={cn("text-lg font-bold font-display tracking-wide", highlight ? "text-primary text-glow" : "text-foreground")}>
        {value}
      </span>
    </div>
  );
}
