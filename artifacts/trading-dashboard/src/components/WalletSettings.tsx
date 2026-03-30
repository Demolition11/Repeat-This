import React, { useState, useEffect, useCallback } from "react";
import { Wallet, Eye, EyeOff, CheckCircle, XCircle, RefreshCw, Zap, ZapOff, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface WalletStatus {
  configured: boolean;
  address?: string;
  funder?: string;
}

interface RealStatus {
  realTradingEnabled: boolean;
  walletConfigured: boolean;
  walletAddress?: string;
}

interface WalletBalance {
  success: boolean;
  balance?: number;
  message?: string;
}

export function WalletSettings() {
  const [isOpen, setIsOpen] = useState(false);
  const [showSecrets, setShowSecrets] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isLoadingBalance, setIsLoadingBalance] = useState(false);
  const [walletStatus, setWalletStatus] = useState<WalletStatus>({ configured: false });
  const [realStatus, setRealStatus] = useState<RealStatus>({ realTradingEnabled: false, walletConfigured: false });
  const [realBalance, setRealBalance] = useState<number | null>(null);
  const [saveMsg, setSaveMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [form, setForm] = useState({
    privateKey: "",
    apiKey: "",
    apiSecret: "",
    apiPassphrase: "",
    funderAddress: "",
  });

  const fetchStatus = useCallback(async () => {
    try {
      const [ws, rs] = await Promise.all([
        fetch("/api/bot/wallet/status").then(r => r.json()) as Promise<WalletStatus>,
        fetch("/api/bot/real/status").then(r => r.json()) as Promise<RealStatus>,
      ]);
      setWalletStatus(ws);
      setRealStatus(rs);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  const fetchBalance = async () => {
    setIsLoadingBalance(true);
    try {
      const data = await fetch("/api/bot/wallet/balance").then(r => r.json()) as WalletBalance;
      if (data.success && data.balance !== undefined) {
        setRealBalance(data.balance);
      } else {
        setSaveMsg({ ok: false, text: data.message ?? "Failed to fetch balance" });
      }
    } catch {
      setSaveMsg({ ok: false, text: "Network error" });
    } finally {
      setIsLoadingBalance(false);
    }
  };

  const handleSave = async () => {
    if (!form.privateKey || !form.apiKey || !form.apiSecret || !form.apiPassphrase || !form.funderAddress) {
      setSaveMsg({ ok: false, text: "All fields are required" });
      return;
    }
    setIsSaving(true);
    setSaveMsg(null);
    try {
      const res = await fetch("/api/bot/wallet/configure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const data = await res.json() as { success: boolean; message: string; address?: string };
      if (data.success) {
        setSaveMsg({ ok: true, text: `Wallet connected: ${data.address?.slice(0, 10)}…` });
        setForm({ privateKey: "", apiKey: "", apiSecret: "", apiPassphrase: "", funderAddress: "" });
        await fetchStatus();
      } else {
        setSaveMsg({ ok: false, text: data.message });
      }
    } catch {
      setSaveMsg({ ok: false, text: "Network error" });
    } finally {
      setIsSaving(false);
    }
  };

  const handleReloadEnv = async () => {
    setIsSaving(true);
    try {
      const res = await fetch("/api/bot/wallet/reload-env", { method: "POST" });
      const data = await res.json() as { success: boolean; message: string };
      setSaveMsg({ ok: data.success, text: data.message });
      if (data.success) await fetchStatus();
    } catch {
      setSaveMsg({ ok: false, text: "Network error" });
    } finally {
      setIsSaving(false);
    }
  };

  const toggleRealTrading = async () => {
    const endpoint = realStatus.realTradingEnabled ? "/api/bot/real/disable" : "/api/bot/real/enable";
    const res = await fetch(endpoint, { method: "POST" });
    const data = await res.json() as { success: boolean; message: string };
    setSaveMsg({ ok: data.success, text: data.message });
    await fetchStatus();
  };

  const inputClass = "w-full bg-black/60 border border-border text-foreground text-xs px-2 py-1.5 font-mono focus:outline-none focus:border-primary transition-colors";

  return (
    <div className="border border-border bg-card/50 shrink-0">
      {/* Header — always visible */}
      <button
        onClick={() => setIsOpen(v => !v)}
        className="w-full h-8 border-b border-border bg-secondary/80 flex items-center px-3 hover:bg-secondary transition-colors"
      >
        <Wallet className="w-4 h-4 mr-2 text-yellow-400" />
        <span className="text-xs tracking-widest text-yellow-400/80">POLYMARKET_WALLET</span>
        <div className="ml-auto flex items-center gap-2">
          {walletStatus.configured ? (
            <span className="flex items-center gap-1 text-[10px] text-green-400">
              <CheckCircle className="w-3 h-3" /> CONNECTED
            </span>
          ) : (
            <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
              <XCircle className="w-3 h-3" /> NOT SET
            </span>
          )}
          {realStatus.realTradingEnabled && (
            <span className="text-[10px] text-primary font-bold animate-pulse">🟢 REAL</span>
          )}
          <span className="text-muted-foreground text-[10px]">{isOpen ? "▲" : "▼"}</span>
        </div>
      </button>

      {isOpen && (
        <div className="p-3 space-y-3 font-mono text-xs">

          {/* Connected wallet info */}
          {walletStatus.configured && (
            <div className="bg-green-950/30 border border-green-800/50 p-2 text-[10px] space-y-0.5">
              <div className="text-green-400 font-bold">✓ Wallet Connected</div>
              <div className="text-muted-foreground break-all">Address: {walletStatus.address}</div>
              {realBalance !== null && (
                <div className="text-yellow-400 font-bold">Balance: ${realBalance.toFixed(2)} USDC</div>
              )}
            </div>
          )}

          {/* Real trading toggle */}
          {walletStatus.configured && (
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant={realStatus.realTradingEnabled ? "destructive" : "default"}
                className={cn("h-7 text-[10px] flex-1", realStatus.realTradingEnabled ? "bg-red-900 hover:bg-red-800" : "bg-primary/20 hover:bg-primary/30 border border-primary")}
                onClick={toggleRealTrading}
              >
                {realStatus.realTradingEnabled ? (
                  <><ZapOff className="w-3 h-3 mr-1" /> DISABLE REAL ORDERS</>
                ) : (
                  <><Zap className="w-3 h-3 mr-1" /> ENABLE REAL ORDERS</>
                )}
              </Button>
              {walletStatus.configured && (
                <Button size="sm" variant="outline" className="h-7 text-[10px] px-2" onClick={fetchBalance} disabled={isLoadingBalance}>
                  <RefreshCw className={cn("w-3 h-3", isLoadingBalance && "animate-spin")} />
                </Button>
              )}
            </div>
          )}

          {realStatus.realTradingEnabled && (
            <div className="bg-red-950/40 border border-red-700/50 p-2 text-[10px] text-red-300 leading-relaxed">
              ⚠️ REAL TRADING ACTIVE — orders will be sent to Polymarket with real USDC. Paper P&L is also tracked for comparison.
            </div>
          )}

          {/* Divider */}
          <div className="border-t border-border/50 pt-2">
            <div className="text-[10px] text-muted-foreground mb-2 uppercase tracking-widest">
              {walletStatus.configured ? "Update Credentials" : "Enter Credentials"}
            </div>
          </div>

          {/* Form */}
          <div className="space-y-1.5">
            <div>
              <label className="text-[10px] text-muted-foreground">Private Key (0x…)</label>
              <div className="relative">
                <input
                  type={showSecrets ? "text" : "password"}
                  placeholder="0xabc123…"
                  value={form.privateKey}
                  onChange={e => setForm(f => ({ ...f, privateKey: e.target.value }))}
                  className={inputClass}
                />
              </div>
            </div>
            <div>
              <label className="text-[10px] text-muted-foreground">API Key</label>
              <input
                type={showSecrets ? "text" : "password"}
                placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                value={form.apiKey}
                onChange={e => setForm(f => ({ ...f, apiKey: e.target.value }))}
                className={inputClass}
              />
            </div>
            <div>
              <label className="text-[10px] text-muted-foreground">API Secret</label>
              <input
                type={showSecrets ? "text" : "password"}
                placeholder="secret"
                value={form.apiSecret}
                onChange={e => setForm(f => ({ ...f, apiSecret: e.target.value }))}
                className={inputClass}
              />
            </div>
            <div>
              <label className="text-[10px] text-muted-foreground">API Passphrase</label>
              <input
                type={showSecrets ? "text" : "password"}
                placeholder="passphrase"
                value={form.apiPassphrase}
                onChange={e => setForm(f => ({ ...f, apiPassphrase: e.target.value }))}
                className={inputClass}
              />
            </div>
            <div>
              <label className="text-[10px] text-muted-foreground">Funder Address (your wallet address)</label>
              <input
                type="text"
                placeholder="0x…"
                value={form.funderAddress}
                onChange={e => setForm(f => ({ ...f, funderAddress: e.target.value }))}
                className={inputClass}
              />
            </div>
          </div>

          {/* Toggle secret visibility */}
          <button
            onClick={() => setShowSecrets(v => !v)}
            className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground transition-colors"
          >
            {showSecrets ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
            {showSecrets ? "Hide" : "Show"} secrets
          </button>

          {/* Action buttons */}
          <div className="flex gap-2">
            <Button
              size="sm"
              className="h-7 text-[10px] flex-1 bg-yellow-600 hover:bg-yellow-500 text-black font-bold"
              onClick={handleSave}
              disabled={isSaving}
            >
              {isSaving ? "Connecting…" : "Connect Wallet"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-[10px] px-2"
              onClick={handleReloadEnv}
              disabled={isSaving}
              title="Load from POLY_* env vars"
            >
              ENV
            </Button>
          </div>

          {/* Status message */}
          {saveMsg && (
            <div className={cn("text-[10px] p-2 border", saveMsg.ok ? "border-green-700 bg-green-950/30 text-green-400" : "border-red-700 bg-red-950/30 text-red-400")}>
              {saveMsg.ok ? "✓" : "✗"} {saveMsg.text}
            </div>
          )}

          {/* Help link */}
          <a
            href="https://docs.polymarket.com/#api"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-info transition-colors"
          >
            <ExternalLink className="w-3 h-3" /> Get API keys: app.polymarket.com → Settings
          </a>
        </div>
      )}
    </div>
  );
}
